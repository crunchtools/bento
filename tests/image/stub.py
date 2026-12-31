#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bento's place in the image while contract.py tests Apache: it streams, holds and echoes."""

from __future__ import annotations

import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8766  # where container/httpd.conf sends requests
EVENTS = 5
EVENT_GAP = 0.5
# How long each kind of path takes. A page takes long enough for mod_http2 to raise its limit
# after it (see container/httpd.conf).
SECONDS = {"hold": 6, "page": 0.15}


class Stub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self) -> None:
        if self.path == "/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.close_connection = True
            for _ in range(EVENTS):
                self.wfile.write(f"data: {time.time()}\n\n".encode())
                time.sleep(EVENT_GAP)
            return
        time.sleep(SECONDS.get(self.path.split("/")[1], 0))
        self._answer({"path": self.path, "host": self.headers.get("Host")})

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self._answer({"bytes": len(body)})

    def _answer(self, doc: dict[str, object]) -> None:
        body = json.dumps(doc).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Stub).serve_forever()
