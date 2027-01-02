# SPDX-License-Identifier: AGPL-3.0-or-later
"""The stdlib HTTP shim: the threaded server, the per-connection handler, and serve()."""

from __future__ import annotations

import gzip
import os
import re
import signal
import socket
import ssl
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import FrameType
from typing import TYPE_CHECKING, cast

# MAX_BODY_BYTES is read off the package namespace so the existing test seam
# (monkeypatch bento.webserver.MAX_BODY_BYTES) still bounds the request body.
from bento import webserver

from ._constants import (
    DEFAULT_TLS_PORT,
    REQUEST_TIMEOUT_SECONDS,
    STATUS_PAYLOAD_TOO_LARGE,
    log,
)
from ._helpers import (
    Response,
    _accepts_gzip,
    _is_compressible,
    _json,
    _merge_vary,
)

if TYPE_CHECKING:
    from . import BentoApp


class _BentoHTTPServer(ThreadingHTTPServer):
    """A threaded HTTP server that carries the BentoApp its handlers read from."""

    # HTTP/2 brings a browser's requests all at once. Past the default queue of 5, a connection is
    # dropped and retried a second later.
    request_queue_size = 128

    def __init__(self, server_address: tuple[str, int], app: BentoApp) -> None:
        self.app = app
        super().__init__(server_address, _RequestHandler)

    def handle_error(
        self, request: socket.socket | tuple[bytes, socket.socket], client_address: tuple[str, int]
    ) -> None:
        """A client routinely aborts an in-flight request -- a browser cancels a prefetch, closes a tab, or
        navigates away -- which reaches us as a ConnectionError (reset/broken pipe) on the read or the write.
        That is the client's doing, not a server fault, so note it quietly rather than dumping a traceback that
        reads like a crash (it was the stray ConnectionResetError in the browser-flow logs). Only the two
        client-disconnect errors are swallowed; any other exception keeps the default traceback."""
        if isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError)):
            log.debug("client %s disconnected mid-request", client_address)
            return
        super().handle_error(request, client_address)


class _RequestHandler(BaseHTTPRequestHandler):
    """Reads one request, bounds its body, and writes the app's Response back."""

    protocol_version = "HTTP/1.1"
    server_version = "Bento"
    # A per-request socket timeout, so a slow or stalled client cannot tie up a worker
    # thread indefinitely (constitution K1: bound every request in time as well as size).
    timeout = REQUEST_TIMEOUT_SECONDS

    def do_GET(self) -> None:
        self._serve("GET")

    def do_POST(self) -> None:
        self._serve("POST")

    def do_PATCH(self) -> None:
        self._serve("PATCH")

    def do_DELETE(self) -> None:
        self._serve("DELETE")

    def do_OPTIONS(self) -> None:
        self._serve("OPTIONS")

    def _serve(self, method: str) -> None:
        app = cast("_BentoHTTPServer", self.server).app
        body = b""
        if method in ("POST", "PATCH"):
            length = int(self.headers.get("Content-Length") or 0)
            if length > webserver.MAX_BODY_BYTES:
                self._write(_json(STATUS_PAYLOAD_TOO_LARGE, {"error": "request too large"}))
                return
            body = self.rfile.read(length) if length > 0 else b""
        self._write(app.handle(method, self.path, self.headers.get("Origin"), body))

    def _write(self, response: Response) -> None:
        body = response.body
        headers = dict(response.extra_headers)
        if (
            response.status not in (204, 304)
            and "Content-Encoding" not in headers
            and _accepts_gzip(self.headers.get("Accept-Encoding"))
            and _is_compressible(response.content_type, len(body))
        ):
            body = gzip.compress(body, compresslevel=6)
            headers["Content-Encoding"] = "gzip"
            headers["Vary"] = _merge_vary(headers.get("Vary"), "Accept-Encoding")
        self.send_response(response.status)
        self.send_header("Content-Type", response.content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def log_message(self, fmt: str, *args: object) -> None:
        # What follows the "?" can hold his search words or somebody's address, so it isn't logged.
        log.info("%s - %s", self.address_string(), re.sub(r"\?\S*", "?...", fmt % args))


def _tls_context() -> ssl.SSLContext | None:
    """A server-side TLS context when BENTO_TLS_CERT and BENTO_TLS_KEY both name readable
    files, else None (plain HTTP). Install needs a secure context, so a cert that is set but
    cannot be loaded fails loudly rather than silently downgrading to HTTP."""
    cert = os.environ.get("BENTO_TLS_CERT")
    key = os.environ.get("BENTO_TLS_KEY")
    if not cert or not key:
        return None
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    # Refuse the long-broken TLS 1.0/1.1: a phone installing the app only needs 1.2+.
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    try:
        context.load_cert_chain(certfile=cert, keyfile=key)
    except OSError:
        # ssl.SSLError and the file errors both subclass OSError; surface and re-raise so
        # the caller (cli) exits non-zero instead of binding plain HTTP.
        log.exception("BENTO_TLS_CERT/KEY are set but the certificate could not be loaded")
        raise
    return context


def serve(app: BentoApp, host: str, port: int) -> None:
    """Run the server until stopped (blocking). ``host`` defaults to loopback for a direct
    run; an empty ``host`` binds every interface, which the container opts into
    (``BENTO_HOST=0.0.0.0``). Plain HTTP always serves on ``port`` so the browser extension
    can POST to loopback (where a public cert does not apply). When BENTO_TLS_CERT and
    BENTO_TLS_KEY are set, the same app and store ALSO serve HTTPS on ``BENTO_TLS_PORT``
    (default 8443) from a second socket -- that is the secure context a phone needs to
    install the app."""
    httpd = _BentoHTTPServer((host, port), app)
    servers = [httpd]

    context = _tls_context()
    tls_httpd = None
    if context is not None:
        tls_port = int(os.environ.get("BENTO_TLS_PORT", str(DEFAULT_TLS_PORT)))
        tls_httpd = _BentoHTTPServer((host, tls_port), app)
        tls_httpd.socket = context.wrap_socket(tls_httpd.socket, server_side=True)
        servers.append(tls_httpd)

    def _stop(_signum: int, _frame: FrameType | None) -> None:
        # shutdown() must run off each server's serve_forever() thread, or it deadlocks.
        for server in servers:
            threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    log.info("Bento serving HTTP on port %d (host=%s)", port, host or "all interfaces")
    # Async summariser: summarise threads on sync so opening one serves a stored summary.
    threading.Thread(target=app.run_summarizer_worker, daemon=True, name="bento-summarizer").start()
    threading.Thread(target=app.run_history_pruner, daemon=True, name="bento-history-pruner").start()
    if tls_httpd is not None:
        log.info("Bento also serving HTTPS on port %d", tls_port)
        threading.Thread(target=tls_httpd.serve_forever, daemon=True).start()
    try:
        httpd.serve_forever()
    finally:
        for server in servers:
            server.server_close()
